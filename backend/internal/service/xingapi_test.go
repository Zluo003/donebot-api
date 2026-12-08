//go:build unit

package service

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Wei-Shaw/sub2api/internal/config"
	"github.com/Wei-Shaw/sub2api/internal/pkg/tlsfingerprint"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

func xingAPITestAccount(baseURL, downstream, upstream string) *Account {
	if baseURL == "" {
		baseURL = "https://xingapi.top"
	}
	if downstream == "" {
		downstream = "happywan"
	}
	if upstream == "" {
		upstream = "happywan"
	}
	return &Account{
		ID:       19,
		Platform: PlatformOpenAI,
		Type:     AccountTypeAPIKey,
		Credentials: map[string]any{
			"api_key":             "synthetic-xingapi-key",
			"base_url":            baseURL,
			"openai_capabilities": []string{"xingapi"},
			"model_mapping":       map[string]any{downstream: upstream},
		},
	}
}

func TestXingAPIURLBuilderPreventsDoubleV1(t *testing.T) {
	for _, base := range []string{"https://xingapi.top", "https://xingapi.top/", "https://xingapi.top/v1", "https://xingapi.top/v1/"} {
		createURL, err := buildXingAPIURL(base, XingAPIEndpointCreate, "")
		require.NoError(t, err, base)
		require.Equal(t, "https://xingapi.top/v1/videos/generations", createURL)

		statusURL, err := buildXingAPIURL(base, XingAPIEndpointStatus, "videoprep_abc123")
		require.NoError(t, err, base)
		require.Equal(t, "https://xingapi.top/v1/videos/videoprep_abc123", statusURL)

		contentURL, err := buildXingAPIURL(base, XingAPIEndpointContent, "videoprep_abc123")
		require.NoError(t, err, base)
		require.Equal(t, "https://xingapi.top/v1/videos/videoprep_abc123/content", contentURL)
	}
	_, err := buildXingAPIURL("https://xingapi.top", XingAPIEndpointStatus, "../secret")
	require.Error(t, err)
}

func TestXingAPINativeRequestValidationAndNormalization(t *testing.T) {
	for _, body := range []string{
		`{"model":"happywan","prompt":"aerial highway","resolution":"480p","duration":2,"ratio":"16:9"}`,
		`{"model":"happywan-prime","prompt":"aerial highway","resolution":"720P","seconds":"45","aspect_ratio":"21:9","generate_audio":false,"seed":42}`,
		`{"model":"happywan","prompt":"audio only ref","resolution":"1080p","duration":10,"ratio":"9:16","audios":["https://example.com/voice.mp3"]}`,
		`{"model":"happywan","prompt":"frames","resolution":"720p","duration":6,"ratio":"1:1","first_frame_url":"https://example.com/start.jpg","last_frame_url":"https://example.com/end.jpg"}`,
	} {
		info, err := ParseXingAPIRequest([]byte(body))
		require.NoError(t, err, body)
		require.Contains(t, []string{"480p", "720p", "1080p"}, info.Resolution)
		require.GreaterOrEqual(t, info.DurationSeconds, 2)
		require.LessOrEqual(t, info.DurationSeconds, 45)
	}

	// Max multimodal references: 50 images + 10 videos + 10 audios = 70 total
	images := make([]string, 50)
	for i := range images {
		images[i] = fmt.Sprintf("https://example.com/img-%d.jpg", i+1)
	}
	videos := make([]string, 10)
	for i := range videos {
		videos[i] = fmt.Sprintf("https://example.com/vid-%d.mp4", i+1)
	}
	audios := make([]string, 10)
	for i := range audios {
		audios[i] = fmt.Sprintf("https://example.com/aud-%d.mp3", i+1)
	}
	rawMax, _ := json.Marshal(map[string]any{
		"model": "happywan", "prompt": "all refs", "resolution": "1080P", "duration": 12, "ratio": "3:4",
		"images": images, "videos": videos, "audios": audios, "generate_audio": true, "seed": 0,
	})
	normalized, info, err := normalizeXingAPICreateBody(rawMax, "happywan")
	require.NoError(t, err)
	require.Equal(t, "1080p", info.Resolution)
	require.Len(t, info.InputImageURLs, 50)
	require.True(t, info.HasReferenceVideo)
	require.Equal(t, "1080p", gjson.GetBytes(normalized, "resolution").String())
	require.Equal(t, 50, len(gjson.GetBytes(normalized, "images").Array()))
	require.Equal(t, 10, len(gjson.GetBytes(normalized, "videos").Array()))
	require.Equal(t, 10, len(gjson.GetBytes(normalized, "audios").Array()))
	require.True(t, gjson.GetBytes(normalized, "generate_audio").Bool())

	// Exceeding limits
	overImgs := append(append([]string(nil), images...), "https://example.com/img-51.jpg")
	rawOver, _ := json.Marshal(map[string]any{"model": "happywan", "prompt": "over", "resolution": "720p", "duration": 6, "ratio": "16:9", "images": overImgs})
	_, err = ParseXingAPIRequest(rawOver)
	require.ErrorContains(t, err, "at most 50")

	tooLongPrompt := strings.Repeat("a", 25001)
	rawLong, _ := json.Marshal(map[string]any{"model": "happywan", "prompt": tooLongPrompt, "resolution": "720p", "duration": 6, "ratio": "16:9"})
	_, err = ParseXingAPIRequest(rawLong)
	require.ErrorContains(t, err, "25000")

	invalid := []string{
		`[]`,
		`{}`,
		`{"model":"happywan","prompt":" ","resolution":"720p","duration":5,"ratio":"16:9"}`,
		`{"model":"happywan","prompt":"waves","resolution":"4k","duration":5,"ratio":"16:9"}`,
		`{"model":"happywan","prompt":"waves","resolution":"720p","duration":1,"ratio":"16:9"}`,
		`{"model":"happywan","prompt":"waves","resolution":"720p","duration":46,"ratio":"16:9"}`,
		`{"model":"happywan","prompt":"waves","resolution":"720p","duration":-1,"ratio":"16:9"}`,
		`{"model":"happywan","prompt":"waves","resolution":"720p","duration":5,"ratio":"adaptive"}`,
		`{"model":"happywan","prompt":"waves","resolution":"720p","duration":5,"ratio":"16:9","stream":true}`,
		`{"model":"happywan","prompt":"waves","resolution":"720p","duration":5,"ratio":"16:9","audio":true,"generate_audio":false}`,
		`{"model":"happywan","prompt":"waves","resolution":"720p","duration":5,"ratio":"16:9","seed":-1}`,
		`{"model":"happywan","prompt":"waves","resolution":"720p","duration":5,"ratio":"16:9","output_format":"mov"}`,
		`{"model":"happywan","prompt":"waves","resolution":"720p","duration":5,"ratio":"16:9","last_frame_url":"https://example.com/end.jpg"}`,
		`{"model":"happywan","prompt":"waves","resolution":"720p","duration":5,"ratio":"16:9","images":["data:image/png;base64,AAAA"]}`,
	}
	for _, body := range invalid {
		_, err := ParseXingAPIRequest([]byte(body))
		require.Error(t, err, body)
	}
}

func TestXingAPIForwardCreateStatusUnwrapAndNoURLCompletion(t *testing.T) {
	body := []byte(`{"model":"happywan","prompt":"waves","duration":8,"resolution":"720P","ratio":"16:9","generate_audio":true}`)
	upstream := &grokMediaContentUpstreamStub{response: grokMediaContentStatusResponse(`{"data":{"id":"videoprep_task_99","object":"video","status":"PREPARING"}}`)}
	svc := &OpenAIGatewayService{httpUpstream: upstream}
	c, w := grokMediaContentTestContext(http.MethodPost, "/v1/videos", nil)
	result, err := svc.ForwardXingAPI(context.Background(), c, xingAPITestAccount("https://xingapi.top/v1", "happywan", "happywan-svip"), XingAPIEndpointCreate, "", body)
	require.NoError(t, err)
	require.Empty(t, w.Body.String())
	require.Equal(t, "xingapi:videoprep_task_99", result.ResponseID)
	require.Equal(t, 8, result.VideoDurationSeconds)
	require.Equal(t, "720p", result.VideoResolution)
	require.Equal(t, "https://xingapi.top/v1/videos/generations", upstream.request.URL.String())
	require.Equal(t, "Bearer synthetic-xingapi-key", upstream.request.Header.Get("Authorization"))
	forwarded, err := io.ReadAll(upstream.request.Body)
	require.NoError(t, err)
	require.Equal(t, "happywan-svip", gjson.GetBytes(forwarded, "model").String())
	require.Equal(t, "720p", gjson.GetBytes(forwarded, "resolution").String())

	// Status variants inside top-level and data envelopes
	for rawStatus, want := range map[string]string{
		"preparing":   "queued",
		"queued":      "queued",
		"pending":     "queued",
		"submitted":   "queued",
		"running":     "in_progress",
		"processing":  "in_progress",
		"in_progress": "in_progress",
		"completed":   "completed",
		"SUCCEEDED":   "completed",
		"success":     "completed",
		"done":        "completed",
		"finished":    "completed",
		"failed":      "failed",
		"failure":     "failed",
		"error":       "failed",
		"cancelled":   "cancelled",
		"canceled":    "cancelled",
		"expired":     "expired",
	} {
		payload := fmt.Sprintf(`{"data":{"id":"videoprep_task_99","status":%q,"error_message":"upstream issue"}}`, rawStatus)
		svc.httpUpstream = &grokMediaContentUpstreamStub{response: grokMediaContentStatusResponse(payload)}
		c, _ = grokMediaContentTestContext(http.MethodGet, "/v1/videos/videoprep_task_99", nil)
		statusRes, err := svc.ForwardXingAPI(context.Background(), c, xingAPITestAccount("", "happywan", "happywan"), XingAPIEndpointStatus, "xingapi:videoprep_task_99", nil)
		require.NoError(t, err, rawStatus)
		require.Equal(t, want, gjson.GetBytes(statusRes.SeedanceResponseBody, "status").String(), rawStatus)
		if want == "completed" {
			// Completed status without direct video_url still marks VideoCount=1 because /content is authoritative.
			require.Equal(t, 1, statusRes.VideoCount, rawStatus)
		} else {
			require.Zero(t, statusRes.VideoCount, rawStatus)
		}
		if want == "failed" || want == "cancelled" || want == "expired" {
			require.Equal(t, "upstream issue", gjson.GetBytes(statusRes.SeedanceResponseBody, "error.message").String())
		}
	}
}

func TestXingAPIContentDownloadDirectCrossOriginRedirectAndRejectNonVideo(t *testing.T) {
	mp4Bytes := append([]byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'm', 'p', '4', '2'}, bytes.Repeat([]byte("V"), 64)...)

	// 1. Cross-origin 302 redirect strips Authorization header before hitting storage host.
	var storageAuth string
	storage := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		storageAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(mp4Bytes)
	}))
	defer storage.Close()

	var xingAuth string
	var xingPath string
	xingServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		xingAuth = r.Header.Get("Authorization")
		xingPath = r.URL.Path
		http.Redirect(w, r, storage.URL+"/signed/out.mp4?sig=abc", http.StatusFound)
	}))
	defer xingServer.Close()

	testCfg := &config.Config{Security: config.SecurityConfig{URLAllowlist: config.URLAllowlistConfig{AllowInsecureHTTP: true}}}
	svc := &OpenAIGatewayService{
		cfg:          testCfg,
		httpUpstream: &xingAPIHTTPClientUpstream{client: xingServer.Client()},
		generatedMedia: &generatedMediaUploader{
			client: storage.Client(),
		},
	}
	account := xingAPITestAccount(xingServer.URL, "happywan", "happywan")
	c, w := grokMediaContentTestContext(http.MethodGet, "/v1/videos/videoprep_1/content", nil)
	err := svc.WriteXingAPIVideoContent(context.Background(), c, account, "videoprep_1", &OpenAIForwardResult{
		SeedanceResponseBody: []byte(`{"id":"videoprep_1","status":"completed"}`),
	}, 10)
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, w.Code)
	require.Equal(t, "/v1/videos/videoprep_1/content", xingPath)
	require.Equal(t, "Bearer synthetic-xingapi-key", xingAuth)
	require.Empty(t, storageAuth, "cross-origin redirect must strip XingAPI Authorization header")
	require.Equal(t, mp4Bytes, w.Body.Bytes())

	// 2. Reject HTML/JSON disguised as MP4
	for _, bad := range []struct {
		ct   string
		body string
	}{
		{"application/json", `{"error":"expired"}`},
		{"text/html; charset=utf-8", `<html><body>403</body></html>`},
		{"application/octet-stream", `<html><body>fake html</body></html>`},
	} {
		badServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", bad.ct)
			_, _ = w.Write([]byte(bad.body))
		}))
		svcBad := &OpenAIGatewayService{cfg: testCfg, httpUpstream: &xingAPIHTTPClientUpstream{client: badServer.Client()}}
		cBad, _ := grokMediaContentTestContext(http.MethodGet, "/v1/videos/videoprep_bad/content", nil)
		err := svcBad.WriteXingAPIVideoContent(context.Background(), cBad, xingAPITestAccount(badServer.URL, "happywan", "happywan"), "videoprep_bad", &OpenAIForwardResult{
			SeedanceResponseBody: []byte(`{"id":"videoprep_bad","status":"completed"}`),
		}, 10)
		badServer.Close()
		require.Error(t, err, bad.ct)
	}
}

type xingAPIHTTPClientUpstream struct {
	client *http.Client
}

func (u *xingAPIHTTPClientUpstream) Do(req *http.Request, _ string, _ int64, _ int) (*http.Response, error) {
	c := *u.client
	if HTTPUpstreamRedirectsDisabled(req.Context()) {
		c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	}
	return c.Do(req)
}

func (u *xingAPIHTTPClientUpstream) DoWithTLS(req *http.Request, proxy string, accountID int64, concurrency int, _ *tlsfingerprint.Profile) (*http.Response, error) {
	return u.Do(req, proxy, accountID, concurrency)
}

func TestXingAPIMultiTierPrepaymentUnifiedMediaAndAdminPricing(t *testing.T) {
	p480, p720, p1080 := 0.189, 0.299, 0.599
	gid := int64(7)
	billing := NewBillingService(&config.Config{}, nil)
	repo := &doneBotPrepaidStub{}
	svc := &OpenAIGatewayService{billingService: billing, resolver: NewModelPricingResolver(nil, billing), usageBillingRepo: repo}
	key := &APIKey{ID: 2, UserID: 1, User: &User{ID: 1}, GroupID: &gid, Group: &Group{ID: gid, RateMultiplier: 1, ModelPricing: []ChannelModelPricing{
		{Models: []string{"happywan"}, BillingMode: BillingModeVideo, Intervals: []PricingInterval{
			{TierLabel: "480p", PerRequestPrice: &p480},
			{TierLabel: "720p", PerRequestPrice: &p720},
			{TierLabel: "1080p", PerRequestPrice: &p1080},
		}},
	}}}
	ctx := WithDoneBotMediaReceipt(context.Background(), uuid.NewString())
	for _, tc := range []struct {
		res      string
		seconds  int
		expected float64
	}{
		{"480p", 5, 0.945},
		{"720p", 10, 2.99},
		{"1080p", 45, 26.955},
	} {
		require.NoError(t, svc.PrepayDoneBotXingAPI(ctx, key, xingAPITestAccount("", "happywan", "happywan"), "happywan", GrokMediaRequestInfo{DurationSeconds: tc.seconds, Resolution: tc.res}))
		require.InDelta(t, tc.expected, repo.p.Amount, 1e-6, tc.res)
		require.Equal(t, "submitted", repo.p.Snapshot.VideoBilling)
		require.Equal(t, tc.res, repo.p.Snapshot.Tier)
	}
	for _, badSeconds := range []int{1, 46} {
		info := GrokMediaRequestInfo{DurationSeconds: badSeconds, Resolution: "720p"}
		_, ok := svc.XingAPIInflightCost(ctx, key, "happywan", info)
		require.False(t, ok)
		require.ErrorIs(t, svc.PrepayDoneBotXingAPI(ctx, key, xingAPITestAccount("", "happywan", "happywan"), "happywan", info), ErrDoneBotMediaInvalid)
	}

	// ConvertUnifiedMedia for text, reference, first_frame, first_last_frame, options
	for _, tc := range []struct {
		name string
		body string
		want func(t *testing.T, native []byte)
	}{
		{
			name: "text_with_options",
			body: `{"protocol":"donebot.media.v1","model":"happywan","mode":"text","prompt":"sunrise","duration":6,"resolution":"720P","aspect_ratio":"16:9","output_format":"mp4","options":{"generate_audio":false,"seed":123}}`,
			want: func(t *testing.T, native []byte) {
				require.Equal(t, "720p", gjson.GetBytes(native, "resolution").String())
				require.Equal(t, "16:9", gjson.GetBytes(native, "ratio").String())
				require.False(t, gjson.GetBytes(native, "generate_audio").Bool())
				require.Equal(t, int64(123), gjson.GetBytes(native, "seed").Int())
				require.False(t, gjson.GetBytes(native, "output_format").Exists())
				_, err := ParseXingAPIRequest(native)
				require.NoError(t, err)
			},
		},
		{
			name: "reference_multimodal",
			body: `{"protocol":"donebot.media.v1","model":"happywan","mode":"reference","prompt":"follow","duration":10,"resolution":"1080p","aspect_ratio":"9:16","references":[{"type":"image","role":"reference","url":"https://assets.invalid/1.jpg"},{"type":"video","role":"reference","url":"https://assets.invalid/1.mp4"},{"type":"audio","role":"reference","url":"https://assets.invalid/1.mp3"}]}`,
			want: func(t *testing.T, native []byte) {
				require.Equal(t, "https://assets.invalid/1.jpg", gjson.GetBytes(native, "images.0").String())
				require.Equal(t, "https://assets.invalid/1.mp4", gjson.GetBytes(native, "videos.0").String())
				require.Equal(t, "https://assets.invalid/1.mp3", gjson.GetBytes(native, "audios.0").String())
				require.True(t, gjson.GetBytes(native, "generate_audio").Bool())
				_, err := ParseXingAPIRequest(native)
				require.NoError(t, err)
			},
		},
		{
			name: "first_last_frame_preserves_order",
			body: `{"protocol":"donebot.media.v1","model":"happywan","mode":"first_last_frame","prompt":"transition","duration":8,"resolution":"480p","aspect_ratio":"21:9","references":[{"type":"image","role":"last_frame","url":"https://assets.invalid/end.jpg"},{"type":"image","role":"first_frame","url":"https://assets.invalid/start.jpg"}]}`,
			want: func(t *testing.T, native []byte) {
				require.Equal(t, "https://assets.invalid/start.jpg", gjson.GetBytes(native, "first_frame_url").String())
				require.Equal(t, "https://assets.invalid/end.jpg", gjson.GetBytes(native, "last_frame_url").String())
				_, err := ParseXingAPIRequest(native)
				require.NoError(t, err)
				xingBody, _, err := normalizeXingAPICreateBody(native, "happywan")
				require.NoError(t, err)
				require.Equal(t, "https://assets.invalid/start.jpg", gjson.GetBytes(xingBody, "images.0").String())
				require.Equal(t, "https://assets.invalid/end.jpg", gjson.GetBytes(xingBody, "images.1").String())
				ntBody, _, err := normalizeHappyWanNewTokenCreateBody(native, "happywan")
				require.NoError(t, err)
				require.Equal(t, "first_frame", gjson.GetBytes(ntBody, "content.1.role").String())
				require.Equal(t, "https://assets.invalid/start.jpg", gjson.GetBytes(ntBody, "content.1.image_url.url").String())
				require.Equal(t, "last_frame", gjson.GetBytes(ntBody, "content.2.role").String())
				require.Equal(t, "https://assets.invalid/end.jpg", gjson.GetBytes(ntBody, "content.2.image_url.url").String())
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			native, path, err := ConvertUnifiedMedia([]byte(tc.body), "video", "happywan")
			require.NoError(t, err)
			require.Empty(t, path)
			tc.want(t, native)
		})
	}

	for _, bad := range []string{
		`{"protocol":"donebot.media.v1","model":"happywan","mode":"edit","prompt":"x","duration":6,"resolution":"720p","aspect_ratio":"16:9","references":[{"type":"video","role":"reference","url":"https://assets.invalid/1.mp4"}]}`,
		`{"protocol":"donebot.media.v1","model":"happywan","mode":"extend","prompt":"x","duration":6,"resolution":"720p","aspect_ratio":"16:9","references":[{"type":"video","role":"reference","url":"https://assets.invalid/1.mp4"}]}`,
		`{"protocol":"donebot.media.v1","model":"happywan","mode":"text","prompt":"x","duration":6,"resolution":"4k","aspect_ratio":"16:9"}`,
		`{"protocol":"donebot.media.v1","model":"happywan","mode":"text","prompt":"x","duration":6,"resolution":"720p","aspect_ratio":"adaptive"}`,
		`{"protocol":"donebot.media.v1","model":"happywan","mode":"text","prompt":"x","duration":6,"resolution":"720p","aspect_ratio":"16:9","output_format":"mov"}`,
		`{"protocol":"donebot.media.v1","model":"happywan","mode":"text","prompt":"x","duration":6,"resolution":"720p","aspect_ratio":"16:9","options":{"seed":-5}}`,
	} {
		_, _, err := ConvertUnifiedMedia([]byte(bad), "video", "happywan")
		require.Error(t, err, bad)
	}

	// Admin 3-tier flat_submitted pricing & public catalog export
	s, a := doneBotCatalogFixture()
	a.candidates[PlatformOpenAI] = []string{"happywan"}
	account := &Account{
		Status: StatusActive, Schedulable: true, GroupIDs: []int64{7}, Platform: PlatformOpenAI, Type: AccountTypeAPIKey,
		Credentials: map[string]any{
			"base_url": "https://xingapi.top", "api_key": "synthetic", "openai_capabilities": []string{"xingapi"},
			"model_mapping": map[string]any{"happywan": "happywan"},
		},
	}
	s.accounts = doneBotCatalogAccountsStub{accounts: []Account{*account}}
	s.channels = doneBotCatalogChannelsStub{}
	rows, err := s.catalog(context.Background(), a.group)
	require.NoError(t, err)
	require.Len(t, rows, 1)
	require.Equal(t, "flat_submitted", rows[0].VideoBilling)
	require.Equal(t, []string{"480p", "720p", "1080p"}, rows[0].VideoResolutions)

	var in DoneBotPricingInput
	require.NoError(t, json.Unmarshal([]byte(`{"models":[{"model":"happywan","pricing":{"video_prices":[{"resolution":"480p","reference_video":false,"price_per_second":0.2},{"resolution":"720p","reference_video":false,"price_per_second":0.3},{"resolution":"1080p","reference_video":false,"price_per_second":0.6}]}}]}`), &in))
	require.NoError(t, s.updatePricing(context.Background(), a.group, "video", in))
	price := matchGroupModelPricing(a.group, "happywan")
	require.NotNil(t, price)
	require.Len(t, price.Intervals, 3)

	// Reject 4k or reference_video=true
	in.Models[0].Pricing.VideoPrices[0].ReferenceVideo = true
	require.Error(t, s.updatePricing(context.Background(), a.group, "video", in))
	in.Models[0].Pricing.VideoPrices[0].ReferenceVideo = false
	in.Models[0].Pricing.VideoPrices[0].Resolution = "4k"
	require.Error(t, s.updatePricing(context.Background(), a.group, "video", in))

	// Public catalog emits 480p/720p/1080p tiers under xingapi.videos.v1
	a.group.ModelAllowlist = GroupModelAllowlist{Enabled: true, Models: []string{"happywan"}}
	rows, err = s.catalog(context.Background(), a.group)
	require.NoError(t, err)
	cat, err := buildDoneBotPublicCatalog(a.group, 1, "inst-1", rows, []Account{*account}, nil, nil)
	require.NoError(t, err)
	require.Len(t, cat.Models, 1)
	require.Equal(t, "xingapi.videos.v1", cat.Models[0].MediaParameters.Protocol.Adapter)
	require.InDelta(t, 0.2, cat.Models[0].Pricing.Tiers["480p"], 1e-8)
	require.InDelta(t, 0.3, cat.Models[0].Pricing.Tiers["720p"], 1e-8)
	require.InDelta(t, 0.6, cat.Models[0].Pricing.Tiers["1080p"], 1e-8)
}

func TestXingAPIDispatchLifecycleAndFailureRefund(t *testing.T) {
	w, repo, upstream, task := doneBotDispatchFixture(t, DoneBotDispatchXingAPI)
	require.NoError(t, w.processDoneBot(context.Background(), &task))
	require.Equal(t, "completed", task.State)
	require.Len(t, upstream.posts, 1)
	require.NotNil(t, repo.settled)
	require.False(t, repo.settled.Failure)
	require.InDelta(t, 0.6, repo.settled.ActualAmount, 1e-8)
	require.Equal(t, "completed", gjson.GetBytes(task.PublicBody(), "status").String())
	require.Equal(t, task.TaskID, gjson.GetBytes(task.PublicBody(), "task_id").String())

	w2, repo2, upstream2, task2 := doneBotDispatchFixture(t, DoneBotDispatchXingAPI)
	upstream2.terminalFailure[1] = true
	require.NoError(t, w2.processDoneBot(context.Background(), &task2))
	require.Equal(t, "failed", task2.State)
	require.NotNil(t, repo2.settled)
	require.True(t, repo2.settled.Failure)
}

func happyWanNewTokenTestAccount(baseURL, downstream, upstream string) *Account {
	if baseURL == "" {
		baseURL = "https://api.newtoken.club"
	}
	if downstream == "" {
		downstream = "happywan"
	}
	if upstream == "" {
		upstream = "happywan"
	}
	return &Account{
		ID:       29,
		Platform: PlatformOpenAI,
		Type:     AccountTypeAPIKey,
		Credentials: map[string]any{
			"api_key":             "synthetic-newtoken-key",
			"base_url":            baseURL,
			"openai_capabilities": []string{"happywan"},
			"upstream_adapter":    HappyWanAdapterNewToken,
			"model_mapping":       map[string]any{downstream: upstream},
		},
	}
}

func TestHappyWanNewTokenURLBuilderAdapterDetectionAndModelSupport(t *testing.T) {
	for _, base := range []string{"https://api.newtoken.club", "https://api.newtoken.club/", "https://api.newtoken.club/api/v3", "https://api.newtoken.club/api/v3/"} {
		createURL, err := buildHappyWanNewTokenURL(base, XingAPIEndpointCreate, "")
		require.NoError(t, err, base)
		require.Equal(t, "https://api.newtoken.club/api/v3/contents/generations/tasks", createURL)

		statusURL, err := buildHappyWanNewTokenURL(base, XingAPIEndpointStatus, "task_hw_1")
		require.NoError(t, err, base)
		require.Equal(t, "https://api.newtoken.club/api/v3/contents/generations/tasks/task_hw_1", statusURL)
	}
	v3URL, err := buildHappyWanNewTokenURL("https://proxy.example.com/v3", XingAPIEndpointCreate, "")
	require.NoError(t, err)
	require.Equal(t, "https://proxy.example.com/v3/contents/generations/tasks", v3URL)
	_, err = buildHappyWanNewTokenURL("https://api.newtoken.club", XingAPIEndpointStatus, "../secret")
	require.Error(t, err)

	ntAcc := happyWanNewTokenTestAccount("", "custom-hw", "happywan-prime")
	require.Equal(t, HappyWanAdapterNewToken, ntAcc.HappyWanUpstreamAdapter())
	require.True(t, ntAcc.SupportsOpenAIEndpointCapability(OpenAIEndpointCapabilityHappyWan))
	require.True(t, ntAcc.SupportsOpenAIEndpointCapability(OpenAIEndpointCapabilityXingAPI))
	require.True(t, ntAcc.SupportsHappyWanModel("custom-hw"))

	ntBadUpstream := happyWanNewTokenTestAccount("", "happywan", "happywan-svip")
	require.False(t, ntBadUpstream.SupportsHappyWanModel("happywan"))

	legacyXing := xingAPITestAccount("", "happywan", "happywan-svip")
	require.Equal(t, HappyWanAdapterXingAPI, legacyXing.HappyWanUpstreamAdapter())
	require.True(t, legacyXing.SupportsOpenAIEndpointCapability(OpenAIEndpointCapabilityHappyWan))
	require.True(t, legacyXing.SupportsHappyWanModel("happywan"))

	newXing := &Account{
		Platform: PlatformOpenAI,
		Type:     AccountTypeAPIKey,
		Credentials: map[string]any{
			"api_key":             "k",
			"base_url":            "https://custom-relay.example",
			"openai_capabilities": []string{"happywan"},
			"upstream_adapter":    HappyWanAdapterXingAPI,
			"model_mapping":       map[string]any{"happywan": "happywan-svip"},
		},
	}
	require.Equal(t, HappyWanAdapterXingAPI, newXing.HappyWanUpstreamAdapter())
	require.True(t, newXing.SupportsHappyWanModel("happywan"))

	inferredXing := &Account{
		Platform: PlatformOpenAI,
		Type:     AccountTypeAPIKey,
		Credentials: map[string]any{
			"api_key":             "k",
			"base_url":            "https://xingapi.top",
			"openai_capabilities": []string{"happywan"},
		},
	}
	require.Equal(t, HappyWanAdapterXingAPI, inferredXing.HappyWanUpstreamAdapter())
}

func TestHappyWanNewTokenCreateStatusContentAndAssetRewrite(t *testing.T) {
	// 1. Flat multimodal request -> NewToken Doubao Ark content array
	flatReq := []byte(`{
		"model":"happywan-prime",
		"prompt":"cinematic rain",
		"duration":10,
		"resolution":"1080P",
		"ratio":"16:9",
		"images":["https://assets.invalid/p1.jpg"],
		"videos":["https://assets.invalid/m1.mp4"],
		"audios":["https://assets.invalid/a1.mp3"],
		"generate_audio":false,
		"seed":42
	}`)
	upstream := &grokMediaContentUpstreamStub{response: grokMediaContentStatusResponse(`{"id":"task_nt_1","status":"queued"}`)}
	svc := &OpenAIGatewayService{httpUpstream: upstream}
	c, _ := grokMediaContentTestContext(http.MethodPost, "/v1/videos", nil)
	res, err := svc.ForwardXingAPI(context.Background(), c, happyWanNewTokenTestAccount("", "happywan-prime", "happywan-prime"), XingAPIEndpointCreate, "", flatReq)
	require.NoError(t, err)
	require.Equal(t, "xingapi:task_nt_1", res.ResponseID)
	require.Equal(t, 10, res.VideoDurationSeconds)
	require.Equal(t, "1080p", res.VideoResolution)
	require.Equal(t, "https://api.newtoken.club/api/v3/contents/generations/tasks", upstream.request.URL.String())
	forwarded, err := io.ReadAll(upstream.request.Body)
	require.NoError(t, err)
	require.Equal(t, "happywan-prime", gjson.GetBytes(forwarded, "model").String())
	require.Equal(t, "text", gjson.GetBytes(forwarded, "content.0.type").String())
	require.Equal(t, "cinematic rain", gjson.GetBytes(forwarded, "content.0.text").String())
	require.Equal(t, "reference_image", gjson.GetBytes(forwarded, "content.1.role").String())
	require.Equal(t, "https://assets.invalid/p1.jpg", gjson.GetBytes(forwarded, "content.1.image_url.url").String())
	require.Equal(t, "reference_video", gjson.GetBytes(forwarded, "content.2.role").String())
	require.Equal(t, "https://assets.invalid/m1.mp4", gjson.GetBytes(forwarded, "content.2.video_url.url").String())
	require.Equal(t, "reference_audio", gjson.GetBytes(forwarded, "content.3.role").String())
	require.Equal(t, "https://assets.invalid/a1.mp3", gjson.GetBytes(forwarded, "content.3.audio_url.url").String())
	require.False(t, gjson.GetBytes(forwarded, "generate_audio").Bool())
	require.Equal(t, int64(42), gjson.GetBytes(forwarded, "seed").Int())

	// 2. Native Ark content array input parses cleanly and rejects mixing with prompt/media
	arkReq := []byte(`{
		"model":"happywan",
		"content":[
			{"type":"text","text":"sunrise"},
			{"type":"image_url","image_url":{"url":"https://assets.invalid/first.jpg"},"role":"first_frame"},
			{"type":"image_url","image_url":{"url":"https://assets.invalid/last.jpg"},"role":"last_frame"}
		],
		"duration":6,
		"resolution":"720p",
		"ratio":"9:16"
	}`)
	arkInfo, err := ParseXingAPIRequest(arkReq)
	require.NoError(t, err)
	require.Equal(t, "sunrise", arkInfo.Prompt)
	require.Equal(t, []string{"https://assets.invalid/first.jpg", "https://assets.invalid/last.jpg"}, arkInfo.InputImageURLs)
	_, err = ParseXingAPIRequest([]byte(`{"model":"happywan","prompt":"dup","content":[{"type":"text","text":"x"}],"duration":6,"resolution":"720p","ratio":"16:9"}`))
	require.Error(t, err)
	_, err = ParseXingAPIRequest([]byte(`{"model":"happywan","images":["https://assets.invalid/1.jpg"],"content":[{"type":"text","text":"x"}],"duration":6,"resolution":"720p","ratio":"16:9"}`))
	require.Error(t, err)

	// 3. Status poll: succeeded without video_url stays in_progress; with video_url completes and captures usage tokens
	svc.httpUpstream = &grokMediaContentUpstreamStub{response: grokMediaContentStatusResponse(`{"id":"task_nt_1","status":"succeeded","content":{}}`)}
	c, _ = grokMediaContentTestContext(http.MethodGet, "/v1/videos/task_nt_1", nil)
	noURLRes, err := svc.ForwardXingAPI(context.Background(), c, happyWanNewTokenTestAccount("", "happywan", "happywan"), XingAPIEndpointStatus, "xingapi:task_nt_1", nil)
	require.NoError(t, err)
	require.Equal(t, "in_progress", gjson.GetBytes(noURLRes.SeedanceResponseBody, "status").String())
	require.Zero(t, noURLRes.VideoCount)

	mp4Bytes := append([]byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'm', 'p', '4', '2'}, bytes.Repeat([]byte("N"), 64)...)
	var cdnAuth string
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cdnAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(mp4Bytes)
	}))
	defer cdn.Close()

	statusPayload := fmt.Sprintf(`{"id":"task_nt_1","model":"happywan","status":"succeeded","content":{"video_url":%q},"usage":{"completion_tokens":120000,"total_tokens":120000}}`, cdn.URL+"/out.mp4")
	svc.httpUpstream = &grokMediaContentUpstreamStub{response: grokMediaContentStatusResponse(statusPayload)}
	c, _ = grokMediaContentTestContext(http.MethodGet, "/v1/videos/task_nt_1", nil)
	doneRes, err := svc.ForwardXingAPI(context.Background(), c, happyWanNewTokenTestAccount("", "happywan", "happywan"), XingAPIEndpointStatus, "xingapi:task_nt_1", nil)
	require.NoError(t, err)
	require.Equal(t, "completed", gjson.GetBytes(doneRes.SeedanceResponseBody, "status").String())
	require.Equal(t, 1, doneRes.VideoCount)
	require.Equal(t, 120000, doneRes.Usage.OutputTokens)
	require.Equal(t, cdn.URL+"/out.mp4", XingAPIVideoURL(doneRes.SeedanceResponseBody))

	// 4. Content download hits CDN directly without Authorization header and never calls /v1/videos/{id}/content
	testCfg := &config.Config{Security: config.SecurityConfig{URLAllowlist: config.URLAllowlistConfig{AllowInsecureHTTP: true}}}
	upstreamCalled := false
	svcDownload := &OpenAIGatewayService{
		cfg: testCfg,
		httpUpstream: happyWanMixedTransport{
			onDo: func(*http.Request, int64) (*http.Response, error) {
				upstreamCalled = true
				return nil, fmt.Errorf("should not call upstream API for NewToken download")
			},
		},
		generatedMedia: &generatedMediaUploader{
			assets: &generatedMediaAssetsStub{policy: DoneBotStoragePolicy{Enabled: true, MaxFileBytes: 10 << 20}},
			client: cdn.Client(),
		},
	}
	cDL, wDL := grokMediaContentTestContext(http.MethodGet, "/v1/videos/task_nt_1/content", nil)
	require.NoError(t, svcDownload.WriteXingAPIVideoContent(context.Background(), cDL, happyWanNewTokenTestAccount("http://upstream.invalid", "happywan", "happywan"), "task_nt_1", doneRes, 10))
	require.False(t, upstreamCalled)
	require.Empty(t, cdnAuth, "NewToken CDN download must not forward account Authorization header")
	require.Equal(t, mp4Bytes, wDL.Body.Bytes())

	// 5. Generated media rewrite updates both video_url and content.video_url
	rewritten, err := svcDownload.RewriteXingAPIGeneratedMedia(context.Background(), happyWanNewTokenTestAccount("http://upstream.invalid", "happywan", "happywan"), 10, "task_nt_1", "task_nt_1", doneRes.SeedanceResponseBody)
	require.NoError(t, err)
	rewrittenURL := gjson.GetBytes(rewritten, "video_url").String()
	require.Equal(t, "https://gateway.example/assets/generated?token=signed", rewrittenURL)
	require.Equal(t, rewrittenURL, gjson.GetBytes(rewritten, "content.video_url").String())
	require.Empty(t, cdnAuth)
}

func TestHappyWanMixedAdapterCatalogAndFailover(t *testing.T) {
	// 1. Mixed NewToken + legacy XingAPI accounts in the same group export a single catalog entry
	s, a := doneBotCatalogFixture()
	a.candidates[PlatformOpenAI] = []string{"happywan"}
	p480, p720, p1080 := 0.2, 0.3, 0.6
	a.group.ModelAllowlist = GroupModelAllowlist{Enabled: true, Models: []string{"happywan"}}
	a.group.ModelPricing = []ChannelModelPricing{{
		Models: []string{"happywan"}, BillingMode: BillingModeVideo,
		Intervals: []PricingInterval{
			{TierLabel: "480p", PerRequestPrice: &p480},
			{TierLabel: "720p", PerRequestPrice: &p720},
			{TierLabel: "1080p", PerRequestPrice: &p1080},
		},
	}}
	ntAccount := Account{
		ID: 1, Priority: 1, Status: StatusActive, Schedulable: true, GroupIDs: []int64{7}, Platform: PlatformOpenAI, Type: AccountTypeAPIKey, Concurrency: 10,
		Credentials: map[string]any{
			"base_url": "https://api.newtoken.club", "api_key": "nt-key",
			"openai_capabilities": []string{"happywan"}, "upstream_adapter": HappyWanAdapterNewToken,
			"model_mapping": map[string]any{"happywan": "happywan"},
		},
	}
	xingAccount := Account{
		ID: 2, Priority: 2, Status: StatusActive, Schedulable: true, GroupIDs: []int64{7}, Platform: PlatformOpenAI, Type: AccountTypeAPIKey, Concurrency: 10,
		Credentials: map[string]any{
			"base_url": "https://xingapi.top", "api_key": "xing-key",
			"openai_capabilities": []string{"xingapi"},
			"model_mapping":       map[string]any{"happywan": "happywan"},
		},
	}
	accounts := []Account{ntAccount, xingAccount}
	s.accounts = doneBotCatalogAccountsStub{accounts: accounts}
	s.channels = doneBotCatalogChannelsStub{}
	rows, err := s.catalog(context.Background(), a.group)
	require.NoError(t, err)
	cat, err := buildDoneBotPublicCatalog(a.group, 1, "inst-1", rows, accounts, nil, nil)
	require.NoError(t, err)
	require.Len(t, cat.Models, 1)
	require.Equal(t, "xingapi.videos.v1", cat.Models[0].MediaParameters.Protocol.Adapter)

	// 2. Dispatch worker fails over from NewToken (400 reject) to legacy XingAPI account
	w, repo, _, task := doneBotDispatchFixture(t, DoneBotDispatchXingAPI)
	var seenPaths []string
	var seenAccounts []int64
	w.service.accountRepo = schedulerTestOpenAIAccountRepo{accounts: accounts}
	w.service.httpUpstream = happyWanMixedTransport{
		onDo: func(req *http.Request, accountID int64) (*http.Response, error) {
			seenPaths = append(seenPaths, req.Method+" "+req.URL.Path)
			seenAccounts = append(seenAccounts, accountID)
			if req.Method == http.MethodPost && accountID == 1 {
				return &http.Response{StatusCode: http.StatusBadRequest, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"error":{"message":"newtoken rejected"}}`))}, nil
			}
			if req.Method == http.MethodPost && accountID == 2 {
				return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"id":"videoprep_fallback","status":"queued"}`))}, nil
			}
			return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"id":"videoprep_fallback","status":"completed","video_url":"https://assets.example.test/movie.mp4"}`))}, nil
		},
	}
	require.NoError(t, w.processDoneBot(context.Background(), &task))
	require.Equal(t, "queued", task.State)
	require.Nil(t, repo.settled)
	task = repo.job
	require.NoError(t, w.processDoneBot(context.Background(), &task))
	require.Equal(t, "completed", task.State)
	require.NotNil(t, repo.settled)
	require.False(t, repo.settled.Failure)
	require.Equal(t, []int64{1, 2, 2}, seenAccounts)
	require.Equal(t, []string{
		"POST /api/v3/contents/generations/tasks",
		"POST /v1/videos/generations",
		"GET /v1/videos/videoprep_fallback",
	}, seenPaths)
}

type happyWanMixedTransport struct {
	onDo func(req *http.Request, accountID int64) (*http.Response, error)
}

func (t happyWanMixedTransport) Do(req *http.Request, _ string, accountID int64, _ int) (*http.Response, error) {
	return t.onDo(req, accountID)
}

func (t happyWanMixedTransport) DoWithTLS(req *http.Request, proxy string, accountID int64, concurrency int, _ *tlsfingerprint.Profile) (*http.Response, error) {
	return t.Do(req, proxy, accountID, concurrency)
}
